import redis
from API.schema import InputSchema , OutputSchema
import json
import hashlib
import numpy as np
from Rag_Pipelines.rag_pipeline import build_chain_for_video , embedding
redis_client = redis.Redis(host='127.0.0.1' , port = 6379 , db = 0)

#adding a threshold for semantic finding in cache 
threshold = 0.85

#converting question to normalized  vector by dividing by length of vector
def  embedd_question(text:str):
    vector = np.array(embedding.embed_query(text.strip().lower()))
    return  vector / np.linalg.norm(vector)

def gen_cache_key(input:InputSchema):
    data = input.model_dump()
    data['question'] = data['question'].strip().lower()
    raw = json.dumps(data, sort_keys=True)
    return f'cache_key:{input.video_id}:{hashlib.sha256(raw.encode()).hexdigest()}' # video id along with  hash key 


def get_cache_result(input: InputSchema):
    #check first by exact match so to avoid the expensive method one
    cache_key = gen_cache_key(input)
    cached_result = redis_client.get(cache_key)
    if cached_result:
        print('successfully returned result from cache')
        return OutputSchema(**json.loads(cached_result))

    #semantic matching for  the  querry 
    query_vector = embedd_question(input.question)
    best_score, best_result = 0, None
   
    for key in redis_client.scan_iter(f'cache_key:{input.video_id}:*'):
        saved = redis_client.get(key)
        if  not  saved: 
            continue
        saved = json.loads(saved)
        if 'embedding' not in saved:         
            continue
        score = float(np.dot(query_vector, saved['embedding']))
        if score > best_score:
            best_score, best_result = score, saved

    if best_result and best_score >= threshold:
        print(f'successfully returned result from cache by meaning ({best_score:.2f})')
        return OutputSchema(**best_result)

    return None

def save_new_cache(input: InputSchema , answer:str):
    cache_key = gen_cache_key(input)
    #removed  calling of llm twice 
    
    response_data = OutputSchema(
        video_id=input.video_id,
        question=input.question,
        answer=answer
    )

    #pydantic schema to dict type 
    data = response_data.model_dump()
    #unpacking numpy array 
    data['embedding'] = embedd_question(input.question).tolist() 

    
    redis_client.setex(cache_key, 600 , json.dumps(data))
    return response_data
