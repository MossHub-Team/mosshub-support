FROM golang:1.26 AS build
WORKDIR /app
COPY network/go.mod network/go.sum ./
RUN go mod download
COPY network/ ./
RUN CGO_ENABLED=0 go build -trimpath -o /bin/support ./server && CGO_ENABLED=0 go build -trimpath -o /bin/provision ./provision
FROM debian:bookworm-slim
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /bin/support /bin/provision /usr/local/bin/
USER 65532
ENTRYPOINT ["support"]

