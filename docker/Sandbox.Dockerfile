FROM alpine:3
RUN apk add --no-cache curl ca-certificates
USER 65534:65534
WORKDIR /work
CMD ["sleep", "infinity"]
