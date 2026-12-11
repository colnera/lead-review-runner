// Stands in for the headless client in the synthetic walkthrough. It reads the prompt on stdin and
// prints a fixed review with a mention and an issue reference, so the walkthrough can check that the
// posted body neutralizes them. It prints LEAKED if a synthetic runner secret reached it.
const secrets = ['synthetic-read-token', 'synthetic-posting-token', 'whsec_synthetic'];
let input = '';
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', () => {
  const env = JSON.stringify(process.env);
  const leaked = secrets.some((secret) => input.includes(secret) || env.includes(secret));
  process.stdout.write(leaked ? 'LEAKED' : 'Synthetic review: one nit, cc @someone, see #12.');
});
