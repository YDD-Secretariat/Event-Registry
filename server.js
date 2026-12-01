import 'dotenv/config';
import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import handler from './api/registry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use('/api/registry', express.json({ limit: '12mb' }), handler);

// Never serve source, workbooks (they hold names + phone numbers) or config files.
app.use((req, res, next) => {
  if (/^\/(database|supabase|tools|api|apps-script|node_modules)(\/|$)|^\/(server\.js|package(-lock)?\.json|README\.md)$/i.test(req.path)) return res.status(404).end();
  next();
});
app.use(express.static(__dirname));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.listen(PORT, '0.0.0.0', () => console.log(`Event Registry running on port ${PORT}`));
