#!/bin/sh
mkdir -p /app/data
chown -R appuser:appgroup /app/data
exec su -s /bin/sh appuser -c 'exec node index.js'
