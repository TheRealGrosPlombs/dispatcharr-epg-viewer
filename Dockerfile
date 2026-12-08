FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js remote.js dispatcharr.js env.js epg.js mqtt.js nowplaying.js index.html ./
ENV PORT=7421 DATA_DIR=/data
VOLUME /data
EXPOSE 7421
CMD ["node", "server.js"]
