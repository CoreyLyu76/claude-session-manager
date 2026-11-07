import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BridgeConfig, bridgeRequest, runCoordinator } from './bridgeCore';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const option = (name: string): string | undefined => {
    const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1];
  };
  const configPath = option('--config') || path.join(os.homedir(), '.codex', 'peer-bridge', 'config.json');
  const config: BridgeConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  switch (args[0]) {
    case 'serve': await runCoordinator(config); return;
    case 'state': console.log(JSON.stringify(await bridgeRequest(config, 'GET', '/state'), null, 2)); return;
    case 'send': {
      const filename = option('--file');
      const text = filename ? fs.readFileSync(filename, 'utf8') : option('--message');
      const target = option('--to');
      if (!text || !target) throw new Error('Usage: bridgeCli send --to PEER --file MESSAGE.txt [--kind handoff|status|message]');
      const result = await bridgeRequest(config, 'POST', '/send', {
        from: config.localPeer, to: target, text, kind: option('--kind') || 'message',
      });
      console.log(JSON.stringify({ id: result.message.id, delivery: result.message.delivery, to: result.message.to }));
      return;
    }
    default: throw new Error('Usage: bridgeCli serve | state | send --to PEER --file MESSAGE.txt');
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
