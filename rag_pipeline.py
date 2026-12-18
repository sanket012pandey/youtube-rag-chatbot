from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_huggingface import HuggingFaceEmbeddings
from langchain_experimental.text_splitter import SemanticChunker
from langchain_text_splitters import RecursiveCharacterTextSplitter
from langchain_chroma import Chroma
from langchain_core.prompts import ChatPromptTemplate
from youtube_transcript_api import YouTubeTranscriptApi, TranscriptsDisabled
from langchain_core.runnables import RunnableParallel, RunnablePassthrough, RunnableLambda
from langchain_core.output_parsers import StrOutputParser
from dotenv import load_dotenv

load_dotenv()

#models 
llm = ChatGoogleGenerativeAI(model="gemini-3.8-flash", temperature=0.3, max_tokens=1024 , thinking_budget=0 )
embedding = HuggingFaceEmbeddings(model_name="sentence-transformers/all-MiniLM-L6-v2")
#structuring output
parser = StrOutputParser()

#spliiting text accordingly meaning
text_splitter  = SemanticChunker(
    embeddings=embedding,
    breakpoint_threshold_type="percentile",
    breakpoint_threshold_amount=95,
    min_chunk_size=300
)

#addition of 2 nd spliteer to chunk large huge chunks of  semantic chunker to small 
size_splitter = RecursiveCharacterTextSplitter(
    chunk_size = 1000 ,
    chunk_overlap = 100
)


prompt = ChatPromptTemplate.from_messages([
    ("system", """You are a helpful assistant that answers questions strictly based on the given YouTube video transcript.

Instructions:
- Only use information present in the transcript below to answer the question.
- Each chunk of transcript starts with a timestamp in brackets, like [4:07] (minutes:seconds).
- When citing a timestamp, copy the exact value shown in brackets — do not calculate or estimate it yourself.
- If the transcript does not contain enough information to answer, respond exactly with: "I don't know based on the provided transcript."
- Do not use any outside knowledge or make assumptions beyond what is stated.
- Cite the approximate timestamp where the answer occurs.
- Keep your answer clear and concise.

Transcript:
{context}"""),
    ("human", "{question}\n\nAnswer:")
])


def format_docs(retrieved_doc):
    return '\n\n'.join(doc.page_content for doc in retrieved_doc)

def build_chain_for_video(video_id: str):
    collection_name = f'transcript_{video_id}'  # unique per video avoids cross-video collisions too

    vector_db = Chroma(
        persist_directory='chroma_db',
        embedding_function=embedding,
        collection_name=collection_name
    )

    if vector_db._collection.count() == 0:
        # only fetch + chunk + embed if this video hasn't been processed before
        api = YouTubeTranscriptApi()
        try:
            fetched_transcript = api.fetch(video_id, languages=['hi' , 'en'])
            transcript = ' '.join(snippet.text for snippet in fetched_transcript)
        except TranscriptsDisabled:
            raise ValueError("No transcript available for this video")
        
        semantic_chunks = text_splitter.create_documents([transcript])
        chunks = size_splitter.split_documents(semantic_chunks)
        vector_db.add_documents(chunks)

    retriever = vector_db.as_retriever(
        search_type='mmr',
        search_kwargs={'k': 3, 'lambda_mult': 0.65}
    )

    parllel_chain = RunnableParallel(
        {
            'context': retriever | RunnableLambda(format_docs),
            'question': RunnablePassthrough()
        }
    )

    chain = parllel_chain | prompt | llm | parser
    return chain

#addition of streaming 
def stream_feature(video_id: str , question:str):
    chain = build_chain_for_video(video_id)
    for token in chain.stream(question):
        yield token