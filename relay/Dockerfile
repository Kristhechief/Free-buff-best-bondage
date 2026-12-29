FROM node:22-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY server.mjs /app/server.mjs
EXPOSE 8080
USER node
CMD ["node", "/app/server.mjs"]
