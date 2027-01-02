import traceback
from fastapi import FastAPI , HTTPException , UploadFile , File
from API.schema import InputSchema , OutputSchema
from fastapi.responses import StreamingResponse
from Rag_Pipelines.rag_pipeline import build_chain_for_video
from cache_layer import get_cache_result, save_new_cache
from Rag_Pipelines.rag_tool2 import make_doc_id , index_pdf , build_doc_chain
from pydantic import BaseModel
from fastapi.concurrency import run_in_threadpool
import os, tempfile

app = FastAPI(title='Varuna')

MAX_MB =30

@app.post("/upload")
async def upload_doc(file: UploadFile = File(...)):
    if not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported.")

    data = await file.read()
    if len(data) > MAX_MB * 1024 * 1024:
        raise HTTPException(status_code=400, detail=f"File too large (max {MAX_MB} MB).")

    doc_id = make_doc_id(data)
    with tempfile.NamedTemporaryFile(delete=False, suffix=".pdf") as tmp:
        tmp.write(data)
        tmp_path = tmp.name
    try:
        chunks = await run_in_threadpool(index_pdf, tmp_path, doc_id)   
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    finally:
        os.remove(tmp_path)                    

    return {"doc_id": doc_id, "filename": file.filename, "chunks": chunks}


class DocQuestion(BaseModel):
    doc_id: str
    question: str

@app.post("/ask-doc")
def ask_doc(request: DocQuestion):
    try:
        chain = build_doc_chain(request.doc_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    def generate():
        try:
            for token in chain.stream(request.question):
                yield token
        except Exception as e:
            traceback.print_exc()
            yield "\n\n[Error: could not complete the answer. Please try again.]"

    return StreamingResponse(generate(), media_type="text/plain")

@app.post('/ask' , response_model=OutputSchema)
def ask_question(request:InputSchema):
    cached_response = get_cache_result(request)
    if cached_response:
         #streamingresponse  works on iterable dt
         return StreamingResponse(iter([cached_response.answer]) , media_type="text/plain")

    try:
        chain = build_chain_for_video(request.video_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    #in this part llm is called to perform 3 main jobs 
    def generate():
        saved_new_cache = []
        try:
            #job1&2-> runs llm via .stream and send s token to user at a time + collects token 
            for token in chain.stream(request.question):
                saved_new_cache.append(token)
                yield token
        except Exception as e:
            traceback.print_exc()                       
            yield "[Error: please try again]"
            return

        answer = "".join(saved_new_cache).strip()
        if answer and "I don't know" not in answer.lower():
            try:
                save_new_cache(request, answer)
            except Exception:
                pass

    return StreamingResponse(generate(), media_type="text/plain")