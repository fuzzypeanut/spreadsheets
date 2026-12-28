import { defineConfig } from 'vite';
import {exceljs} from './vite.exceljs';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  base: './',
  plugins: [svelte(), exceljs()],
  worker: { format: 'es', plugins: () => [exceljs()] },
  build: { outDir: 'dist', chunkSizeWarningLimit: 1500 },
});
