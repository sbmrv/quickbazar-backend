// One command for the delivery regression suite: start throwaway MongoDB and Redis in Docker,
// run the unit tests and the scenarios, then remove the containers.
import { spawnSync } from 'node:child_process';

const compose = ['compose', '-f', 'docker-compose.test.yml'];
const run = (command, args, options = {}) => spawnSync(command, args, { stdio: 'inherit', ...options }).status ?? 1;
const fail = (message) => {
  console.error(`\n${message}`);
  process.exit(1);
};

// Bring your own databases by setting both variables; Docker is then not used.
const external = Boolean(process.env.TEST_MONGO_URI && process.env.TEST_REDIS_URL);

let status = 1;
if (!external) {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    fail('Docker is not running. Start Docker Desktop, wait until it is ready, then run this again.');
  }
  if (run('docker', [...compose, 'up', '-d']) !== 0) fail('Could not start the test containers.');
}

try {
  if (!external) {
    // `rs.initiate` fails harmlessly once the set exists, so just repeat until it is primary.
    const script = 'try { rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]}) } catch (e) {}';
    for (let attempt = 0; attempt < 30; attempt += 1) {
      spawnSync('docker', [...compose, 'exec', '-T', 'mongo', 'mongosh', '--quiet', '--eval', script], { stdio: 'ignore' });
      if (run('docker', [...compose, 'up', '-d', '--wait', '--wait-timeout', '5'], { stdio: 'ignore' }) === 0) break;
    }
  }
  status = run(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.delivery.config.js']);
} finally {
  if (!external) run('docker', [...compose, 'down', '--volumes']);
}

console.log(status === 0 ? '\nDELIVERY SCENARIOS PASSED' : '\nDELIVERY SCENARIOS FAILED');
process.exit(status);
