const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { cpus } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');

const execute = promisify(execFile);
const query = `
$p = [Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]::GetInternetConnectionProfile()
if (!$p -or $p.IsWwanConnectionProfile -or !$p.NetworkAdapter) { return }
$c = $p.GetConnectionCost()
if ($c.NetworkCostType -ne 'Unrestricted' -or $c.Roaming -or $c.OverDataLimit -or $c.ApproachingDataLimit -or $c.BackgroundDataUsageRestricted) { return }
$a = $p.NetworkAdapter
if ($a.IanaInterfaceType -notin 6,71) { return }
$nic = [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { $_.Id.Trim('{}') -eq $a.NetworkAdapterId.ToString() } | Select-Object -First 1
if (!$nic) { return }
@{ key = "$($a.NetworkAdapterId):$($p.ProfileName)"; sent = $nic.GetIPStatistics().BytesSent } | ConvertTo-Json -Compress
`;
let pending, checkedAt = 0, previous, result;
async function getMediaNetwork() {
    if (pending) return pending;
    if (Date.now() - checkedAt < 20000) return result;
    checkedAt = Date.now();
    pending = (async () => {
        try {
            const { stdout } = await execute(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
                ['-NoProfile', '-NonInteractive', '-Command', query], { windowsHide: true, timeout: 4000, maxBuffer: 2048 });
            const data = JSON.parse(stdout);
            if (!data.key || !Number.isSafeInteger(data.sent) || data.sent < 0) throw Error('missing');
            const key = createHash('sha256').update(data.key).digest('hex');
            const now = Date.now(), elapsed = now - (previous?.time || 0);
            const loadKbps = previous?.key === key && elapsed > 0 && elapsed < 90000 && data.sent >= previous.sent
                ? (data.sent - previous.sent) * 8 / elapsed : null;
            const counters = cpus().reduce((totals, cpu) => {
                totals.idle += cpu.times.idle;
                totals.total += Object.values(cpu.times).reduce((sum, ticks) => sum + ticks, 0);
                return totals;
            }, { idle: 0, total: 0 });
            const ticks = counters.total - (previous?.total || 0);
            const cpuBusy = previous && ticks > 0 && elapsed < 90000
                ? 1 - (counters.idle - previous.idle) / ticks : null;
            previous = { key, time: now, sent: data.sent, ...counters };
            result = { key, time: now, loadKbps, cpuBusy };
        } catch { previous = result = null; }
        return result;
    })().finally(() => { pending = null; });
    return pending;
}
module.exports = { getMediaNetwork };
