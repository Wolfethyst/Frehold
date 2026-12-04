FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install tsx
COPY src ./src
COPY public ./public
ENV FREHOLD_DATA_DIR=/data NODE_ENV=production
EXPOSE 8787
CMD ["npx", "tsx", "src/server.ts"]
