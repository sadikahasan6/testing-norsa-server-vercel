import { serve } from "bun";

// Vercel serverless function handler
export default async function handler(req: any, res: any) {
  const url = new URL(req.url);
  let pathname = url.pathname;
  
  // Serve the binary at /binary endpoint
  if (pathname === "/binary") {
    const file = await Bun.file("norsa-server");
    if (await file.exists()) {
      const data = await file.arrayBuffer();
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", "attachment; filename=norsa-server");
      res.setHeader("Content-Length", data.byteLength);
      res.end(Buffer.from(data));
    } else {
      res.statusCode = 404;
      res.end("Binary not found");
    }
    return;
  }
  
  // Serve static files from dist directory
  if (pathname === "/") pathname = "/index.html";
  
  try {
    const file = await Bun.file(`./dist${pathname}`);
    if (await file.exists()) {
      const ext = pathname.split(".").pop().toLowerCase();
      const contentTypes: Record<string, string> = {
        html: "text/html",
        css: "text/css",
        js: "application/javascript",
        svg: "image/svg+xml",
        png: "image/png",
        json: "application/json",
        wasm: "application/wasm",
      };
      const contentType = contentTypes[ext] || "application/octet-stream";
      
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=31536000");
      res.end(await file.text());
      return;
    }
    res.statusCode = 404;
    res.end("Not Found");
  } catch (e) {
    res.statusCode = 500;
    res.end("Internal Server Error");
  }
}

// Configure for Vercel Bun runtime
export const config = {
  runtime: "bun",
};
