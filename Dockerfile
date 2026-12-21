FROM node:20-alpine

# Use an unprivileged user for security
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Create app directory
WORKDIR /app

# Install dependencies based on package.json
COPY package*.json ./
RUN npm install --production

# Bundle app source
COPY . .

COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod 755 /app/docker-entrypoint.sh && chown -R appuser:appgroup /app

# Le volume Railway est monté en root. L'entrée le rend accessible à l'utilisateur de l'app.
ENTRYPOINT ["/app/docker-entrypoint.sh"]
