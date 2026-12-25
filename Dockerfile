FROM node:22-slim
WORKDIR /app
COPY server.js server.test.js index.html styles.css app.js manifest.webmanifest ./
RUN node --check server.js && node --check app.js && node --test server.test.js
COPY assets ./assets
EXPOSE 8080
CMD ["node", "server.js"]
