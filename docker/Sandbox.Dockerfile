FROM alpine:3
RUN apk add --no-cache curl ca-certificates grep python3 py3-pip gcc musl-dev python3-dev libffi-dev \
    tesseract-ocr tesseract-ocr-data-eng ffmpeg file \
    && pip3 install --no-cache-dir pwntools --break-system-packages \
    && python3 -c 'from pwn import *; print("pwntools ok")'
COPY tools/godot /opt/redcell-tools/godot
USER 65534:65534
WORKDIR /work
CMD ["sleep", "infinity"]
