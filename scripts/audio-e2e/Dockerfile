FROM mcr.microsoft.com/playwright/python:v1.65.3-noble

RUN apt-get update \
    && apt-get install -y --no-install-recommends flac pulseaudio pulseaudio-utils python3-numpy python3-pip python3-scipy \
    && rm -rf /var/lib/apt/lists/*
# The Python package must match the image's bundled browsers.
RUN pip3 install --no-cache-dir --break-system-packages playwright==1.65.3

WORKDIR /e2e
COPY page.html audio_e2e.py ./
ENTRYPOINT ["python3", "/e2e/audio_e2e.py"]
