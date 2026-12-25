FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --registry=https://registry.npmmirror.com
COPY . .
RUN npm run build
ENV NODE_ENV=production PORT=3100 DATA_DIR=/app/data
EXPOSE 3100
VOLUME ["/app/data"]
CMD ["node", "dist/server/index.js"]
