from langchain_core.tools import tool
from rag_pipeline import stream_feature
from  langchain_community.tools import DuckDuckGoSearchRun

#----tool1----
@tool
def youtube_qa(video_id: str, question: str) -> str:
    """Answer questions about a YouTube video transcript."""
    return "".join(stream_feature(video_id, question))

#----tool2----
search = DuckDuckGoSearchRun(region ='us-en')

#----tool3----
