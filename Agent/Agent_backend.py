from langgraph.graph import  START ,END , StateGraph
from langchain_openai import ChatOpenAI
from langgraph.graph.message import add_messages
from langchain_core.messages import BaseMessage ,HumanMessage 
from typing import TypedDict , Annotated ,List
from langgraph.prebuilt import ToolNode , tools_condition
from dotenv import load_dotenv
from Toolkit.tools import search , youtube_qa , doc_qa
import os 


load_dotenv()

chat_llm = ChatOpenAI(
    model="deepseek/deepseek-v4-flash",
    api_key=os.getenv("OPENROUTER_API_KEY"),
    base_url="https://openrouter.ai/api/v1",
    temperature=0.7,
    max_tokens=1024,
    max_retries=2,
)

tools =[search , youtube_qa ,doc_qa]
llm_with_tools = chat_llm.bind_tools(tools)
print(llm_with_tools)

class ChatState(TypedDict):
    messages:Annotated[List[BaseMessage] , add_messages]

def chatnode(state:ChatState):
    messages = state["messages"]
    response = llm_with_tools.invoke(messages)
    return {'messages': [response]}

tool_node = ToolNode(tools)

graph = StateGraph(ChatState)
graph.add_node('chatnode' , chatnode)
graph.add_node('tools', tool_node)
graph.add_edge(START , 'chatnode')
graph.add_conditional_edges('chatnode' , tools_condition)


workflow = graph.compile()

while True:
    user_msg = input("You: ")

    if user_msg.strip().lower() in {"exit", "break"}:
        break

    print("AI:", end="", flush=True)

    for chunk in workflow.stream(
        {
            "messages": [
                HumanMessage(content=user_msg)
            ]
        },
        stream_mode="messages"
    ):
        message, metadata = chunk

        if message.content:
            print(message.content, end="", flush=True)

    print()
