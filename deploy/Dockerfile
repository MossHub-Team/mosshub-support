FROM node:24-bookworm-slim
WORKDIR /app
COPY server/main.mjs server/main.mjs
COPY web/ web/
RUN mkdir /data && chown node:node /data
USER node
ENV BIND=0.0.0.0 SUPPORT_DATA=/data
CMD ["node","server/main.mjs"]
