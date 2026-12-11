FROM node:24-alpine
# iproute2 provides `tc` for optional netem delay experiments.
RUN apk add --no-cache iproute2
WORKDIR /app
COPY server.mjs writer.mjs ./
COPY src ./src
EXPOSE 8080
CMD ["node", "server.mjs", "/data"]
