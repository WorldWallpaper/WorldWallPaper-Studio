import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: __dirname,
  base: "/studio/",
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  css: {
    postcss: path.resolve(__dirname, "./postcss.config.cjs"),
  },
  build: {
    outDir: path.resolve(__dirname, "../workbench/dist"),
    emptyOutDir: true,
    assetsDir: "assets",
    sourcemap: false,
  },
});
