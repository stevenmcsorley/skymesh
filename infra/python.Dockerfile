FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY api ./api
COPY ingestors ./ingestors
COPY shared ./shared
COPY tests ./tests
COPY TrafficWebCameras.csv ./TrafficWebCameras.csv

CMD ["uvicorn", "api.main:app", "--host", "0.0.0.0", "--port", "8080"]
