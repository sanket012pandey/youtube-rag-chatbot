from langchain_core.tools import tool
from Rag_Pipelines.rag_pipeline import stream_feature
from  langchain_community.tools import DuckDuckGoSearchRun
from Rag_Pipelines.rag_tool2 import build_doc_chain

#----tool1----
@tool
def youtube_qa(video_id: str, question: str) -> str:
    """Answer questions about a YouTube video transcript."""
    return "".join(stream_feature(video_id, question))

#----tool2----
search = DuckDuckGoSearchRun(region ='us-en')

#----tool3----
def doc_qa(doc_id:str , question:str) -> str:
    """Answer's the user querry from provided document or context only"""
    chain = build_doc_chain(doc_id)
    return "".join(chain.stream(question))
