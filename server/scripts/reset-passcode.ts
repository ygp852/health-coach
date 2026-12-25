import path from 'node:path';
import { HealthDatabase } from '../db.js';

const newPasscode = process.argv[2] ?? process.env.APP_RESET_PASSCODE;
if (!newPasscode || newPasscode.trim().length < 4) {
  console.error('用法：npm run reset-passcode -- <新口令（至少4位）>');
  process.exit(1);
}

const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
const db = new HealthDatabase({ dataDir, masterKey: process.env.APP_MASTER_KEY });
db.resetPasscode(newPasscode.trim());
db.close();
console.log('[health-coach] 访问口令已重置，锁定已解除，全部旧会话已吊销。');
