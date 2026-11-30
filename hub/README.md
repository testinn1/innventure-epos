# Site hub

Runs on one till PC per site. Collects that site's print jobs from the EPOS server and sends
them to the kitchen, bar and receipt printers on the pub's network (raw TCP, port 9100).

**Windows tills:** download `innventure-hub-windows-<version>.zip` from the repository's
Releases page and follow `README.txt` inside it. It contains Node.js (signed by the OpenJS
Foundation, checked when the package is built and again by the installer), the hub, and an
installer that sets it to start with the PC as the low-privilege Local Service account and
restart if it stops. Nothing else is installed. Build it with `hub/windows/build.sh`.

**Other machines** (needs Node 22 or later and nothing else):

1. At Home Office: `npm run admin -- hub:create RUSTY "Office PC"` and note the code.
2. On the PC: `EPOS_URL=https://<server> node cli.mjs enrol <CODE>` within 15 minutes.
3. Add the printers: `npm run admin -- printer:add RUSTY Kitchen kitchen 192.168.1.50 impact 40 "Bixolon SRP-275III"`
   (thermal printers: `thermal 48`; give each printer a fixed IP address on the router).
4. Start it: `EPOS_URL=https://<server> node cli.mjs --log`, as a systemd service on Linux.
5. `npm run admin -- printer:test RUSTY Kitchen` prints a test page.

The hub only ever connects to private network addresses on ports 9100 to 9109, and only
holds its own device secret (in `~/.innventure-hub`, readable by its user only). Revoke a hub
with `npm run admin -- device:revoke <id>`; it stops at once.

If the hub stops, tills show a warning after a minute and the kitchen screen keeps working.
