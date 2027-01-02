import hashlib
from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_huggingface import HuggingFaceEmbeddings
from langchain_text_splitters import RecursiveCharacterTextSplitter
from langchain_chroma import Chroma
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.runnables import RunnableParallel, RunnablePassthrough, RunnableLambda
from langchain_core.output_parsers import StrOutputParser
from langchain_community.document_loaders import PyPDFLoader
from langsmith import traceable
from dotenv import load_dotenv

load_dotenv()

llm = ChatGoogleGenerativeAI(model="gemini-3.5-flash-lite", max_output_tokens=600, max_retries=1, timeout=30)
embedding = HuggingFaceEmbeddings(model_name="sentence-transformers/all-MiniLM-L6-v2")
splitter = RecursiveCharacterTextSplitter(chunk_size=1000, chunk_overlap=100)

parser = StrOutputParser()

prompt = ChatPromptTemplate.from_messages([
    ("system", "Answer ONLY from the provided context. Cite the page number like (p. 3) "
               "when possible. If the answer is not in the context, say you don't know."),
    ("human", "Question: {question}\n\nContext:\n{context}")
])


def make_doc_id(file_bytes: bytes) -> str:
    return "doc_" + hashlib.sha256(file_bytes).hexdigest()[:16]


def get_db(doc_id: str) -> Chroma:
    return Chroma(persist_directory="chroma_db", embedding_function=embedding, collection_name=doc_id)


@traceable(name="index_pdf")
def index_pdf(file_path: str, doc_id: str) -> int:
    db = get_db(doc_id)
    if db._collection.count() > 0:
        return db._collection.count()

    docs = PyPDFLoader(file_path).load()
    if not any(d.page_content.strip() for d in docs):
        raise ValueError("No text found in this PDF (it may be a scanned image).")

    #throwing away extra white space
    chunks = [c for c in splitter.split_documents(docs) if c.page_content.strip()]
    if not chunks:
        raise ValueError("No non-empty chunks produced from this PDF.")

    ids = [f"{doc_id}_{i}" for i in range(len(chunks))]
    db.add_documents(chunks, ids=ids)
    return len(chunks)


def format_docs(docs, max_chars=6000):
    parts = []
    total = 0
    for d in docs:
        entry = f"[page {d.metadata.get('page', 0) + 1}] {d.page_content}"
        if total + len(entry) > max_chars:
            break
        parts.append(entry)
        total += len(entry) + 2
    return "\n\n".join(parts)


@traceable(name="build_doc_chain")
def build_doc_chain(doc_id: str):
    db = get_db(doc_id)
    if db._collection.count() == 0:
        raise ValueError("Document not found. Please upload it again.")

    retriever = db.as_retriever(search_type="similarity", search_kwargs={"k": 4})
    parallel = RunnableParallel({
        "context": retriever | RunnableLambda(format_docs),
        "question": RunnablePassthrough(),
    })
    return parallel | prompt | llm | parser