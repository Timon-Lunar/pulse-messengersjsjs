FROM node:22-alpine
WORKDIR /app
COPY package.json server.js mail.js ai.js ./
COPY public ./public
ENV DATA_DIR=/data
VOLUME /data
EXPOSE 3000
CMD ["node", "server.js"]
