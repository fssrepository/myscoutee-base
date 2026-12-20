import { readFile } from 'node:fs/promises';
const client = /(?:^| )MyScouteeMobile\/(Android|iOS) MyScouteeBuild\/(apk|play|huawei|ios)\/([1-9][0-9]{0,9})$/;
const file = process.env.MOBILE_BUILD_FILE || '/etc/myscoutee/update/mobile-builds.properties';
let published,
  expires = 0;
async function load() {
  const values = new Map();
  try {
    for (const line of (await readFile(file, 'utf8')).split('\n')) {
      const index = line.indexOf('=');
      if (index > 0) values.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
    }
  } catch {
    values.clear();
  }
  return values;
}
export async function advertise(reply, agent) {
  const match = client.exec(agent);
  if (!match || (match[1] === 'iOS') !== (match[2] === 'ios')) return;
  const channel = match[2],
    now = performance.now();
  if (now >= expires) {
    expires = now + 5000;
    published = load();
  }
  const value = (await published).get(channel) ?? process.env['MOBILE_' + channel.toUpperCase() + '_BUILD'] ?? '0';
  if (/^[0-9]{1,10}$/.test(value) && Number(value) <= 2147483647 && Number(value) > Number(match[3]))
    reply.header('X-MyScoutee-Mobile-Build', channel + '/' + Number(value));
}
