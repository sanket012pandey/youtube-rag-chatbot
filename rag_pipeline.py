from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_huggingface import HuggingFaceEmbeddings
from langchain_experimental.text_splitter import SemanticChunker
from langchain_text_splitters import RecursiveCharacterTextSplitter
from langchain_chroma import Chroma
from langchain_core.prompts import ChatPromptTemplate
from youtube_transcript_api import YouTubeTranscriptApi, TranscriptsDisabled
from langchain_core.runnables import RunnableParallel, RunnablePassthrough, RunnableLambda
from langchain_core.output_parsers import StrOutputParser
from langsmith import traceable
from dotenv import load_dotenv
import os 

os.environ['LANGSMITH_PROJECT'] = 'final_pipeline_testing-01'

load_dotenv()

#models 
llm = ChatGoogleGenerativeAI(
    model="gemini-3.5-flash-lite",
    max_output_tokens=600,
    thinking_level="low",  
    max_retries=1,          
    timeout=30,             
)
embedding = HuggingFaceEmbeddings(model_name="sentence-transformers/all-MiniLM-L6-v2")
#structuring output
parser = StrOutputParser()

#spliiting text accordingly meaning
text_splitter = RecursiveCharacterTextSplitter(
    chunk_size=500,
    chunk_overlap=75,
    separators=["\n\n", "\n", ". ", " ", ""]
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

@traceable
def format_docs(retrieved_doc):
    return '\n\n'.join(doc.page_content for doc in retrieved_doc)

@traceable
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
        
        chunks = text_splitter.create_documents([transcript])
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
@traceable
def stream_feature(video_id: str , question:str):
    chain = build_chain_for_video(video_id)
    for token in chain.stream(question):
        yield token