// Copia os dados do SQLite para o PostgreSQL. Pare o ZapFlow antes de rodar.
// Uso: DATABASE_URL=postgres://... npm run migrar-para-postgres [-- caminho/da/pasta/data]
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.env.DATABASE_URL) {
  console.error('Defina DATABASE_URL com o endereço do PostgreSQL.');
  process.exit(1);
}
const { migrar } = await import('../server/pg/migrar.mjs');
const pasta = path.resolve(process.argv[2] || fileURLToPath(new URL('../data', import.meta.url)));
try {
  for (const b of migrar(pasta)) {
    console.log(`\n${b.schema}: ${b.tabelas.length} tabelas`);
    for (const [nome, n] of b.tabelas.filter(([, n]) => n)) console.log(`  ${nome}: ${n}`);
  }
  console.log('\nPronto. As contagens conferem. Os arquivos SQLite não foram alterados.');
  console.log('Mantenha data/.secret.key, data/wa e a mídia onde estão.');
} catch (err) {
  console.error(`\nMigração cancelada: ${err.message}`);
  process.exit(1);
}
