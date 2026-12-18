import traceback
from fastapi import FastAPI , HTTPException
from schema import InputSchema , OutputSchema
from fastapi.responses import StreamingResponse
from rag_pipeline import build_chain_for_video
from cache_layer import get_cache_result, save_new_cache

app = FastAPI(title='YouTube RAG Chatbot API')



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