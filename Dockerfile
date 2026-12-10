# Imagem do app Python (Flask + Scrapy) para Cloudflare Containers.
# Tambem serve para rodar em qualquer lugar com Docker.
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=8080 \
    FLASK_ENV=production \
    NFCE_DATA_DIR=/tmp/nfce

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

RUN useradd --create-home --uid 1000 nfce && mkdir -p /tmp/nfce && chown -R nfce /tmp/nfce
USER nfce

EXPOSE 8080

# 2 workers com 4 threads: o spider roda em subprocess e pode levar alguns segundos.
CMD ["sh", "-c", "exec gunicorn wsgi:app --bind 0.0.0.0:${PORT} --workers 2 --threads 4 --timeout 120"]
