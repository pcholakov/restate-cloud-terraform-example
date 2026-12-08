FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY main.js ./
ARG BUILD_ID
ENV BUILD_ID=${BUILD_ID}
CMD ["node", "main.js"]
