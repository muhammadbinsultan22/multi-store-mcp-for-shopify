# Runs Multi-Store MCP for Shopify locally in a container, wrapped by mcp-proxy (stdio -> HTTP on port 8080),
# the same way Glama builds and inspects MCP servers. Production use is the Cloudflare Worker (see README).
#
#   docker build -t multi-store-mcp-for-shopify .
#   docker run --rm -p 8080:8080 -e SHOPIFY_STORE_A="store-a.myshopify.com|shpat_xxx" multi-store-mcp-for-shopify
#
# MCP endpoint: http://localhost:8080/mcp (streamable HTTP) or http://localhost:8080/sse
# Configure stores, switches and LOCAL_POLICY with -e, as described in stdio.mjs and docs/SETUP.md.

FROM node:24-bookworm-slim

WORKDIR /app

RUN npm install -g mcp-proxy@6 && npm cache clean --force

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY stdio.mjs ./

RUN useradd -m -u 1001 mcpuser && chown -R mcpuser:mcpuser /app
USER mcpuser

EXPOSE 8080
CMD ["mcp-proxy", "--port", "8080", "node", "stdio.mjs"]
