from langchain_groq import ChatGroq
from langchain_huggingface import HuggingFaceEmbeddings
from langchain_experimental.text_splitter import SemanticChunker
from langchain_chroma import Chroma
from langchain_core.prompts import ChatPromptTemplate   
from youtube_transcript_api import YouTubeTranscriptApi , TranscriptsDisabled
from langchain_core.runnables import RunnableParallel, RunnablePassthrough ,RunnableLambda
from langchain_core.output_parsers import StrOutputParser
from dotenv import load_dotenv

load_dotenv()


#model set 
llm = ChatGroq(model="openai/gpt-oss-120b", temperature=0.3, max_tokens=500)

embedding = HuggingFaceEmbeddings( model_name="sentence-transformers/all-MiniLM-L6-v2")

#parser
parser = StrOutputParser()

#Indexing
#1. doc ingestion
video_id = "7ARBJQn6QkM"


collection_name = f'transcript{video_id}'
vector_db = Chroma(
    persist_directory='chroma_db',
    embedding_function= embedding,
    collection_name=collection_name
)

#to avoid duplicacy and adding same again and again 
if vector_db._collection.count() == 0:
    api = YouTubeTranscriptApi()
    try:
        fetched_transcript = api.fetch(video_id, languages=['hi', 'en'])
        transcript = ' '.join(s.text for s in fetched_transcript)
    except TranscriptsDisabled:
        raise ValueError("No transcript available for this video")

#chunking  
text_splitter  = SemanticChunker(
    embeddings=embedding,
    breakpoint_threshold_type="percentile",
    breakpoint_threshold_amount=95,
    min_chunk_size=300
)

chunks  = text_splitter.create_documents([transcript])
vector_db.add_documents(chunks)

#retriever
retriever = vector_db.as_retriever(
    search_type = 'mmr' , 
    search_kwargs ={'k':3 , 'lambda_mult':0.65}
)


#prompt template 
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


#formatting context 
def format_docs(retrieved_doc):
    context_text = '\n\n'.join(docs.page_content for docs in retrieved_doc)
    return context_text

parllel_chain = RunnableParallel(
    {
    'context':retriever | RunnableLambda(format_docs),
    'question':RunnablePassthrough()
    }
)

main_chain = parllel_chain | prompt | llm | parser

if __name__ == "__main__":
    results = main_chain.stream("summarize the video in 5 points")
    print(results)

    results2 = main_chain.stream("What does the speaker believe about the future of robotics?")
    print(results2)