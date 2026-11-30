INNVENTURE EPOS SITE HUB FOR WINDOWS
====================================

Sends kitchen and bar tickets from the EPOS to the printers on this pub's network.
Install it on ONE till PC per site, ideally one that stays on during service.

BEFORE YOU START
  1. Give every kitchen and bar printer a fixed IP address on the router.
  2. Ask Home Office for a hub code (valid 15 minutes, once):
       npm run admin -- hub:create RUSTY "Office PC"
  3. Home Office adds the printers:
       npm run admin -- printer:add RUSTY Kitchen kitchen 192.168.1.50 impact 40 "Bixolon SRP-275III"

INSTALL
  1. Unzip this folder anywhere on the PC.
  2. Right-click Start > "Terminal (Admin)" or "Windows PowerShell (Admin)".
  3. Go to the unzipped folder, e.g.  cd $HOME\Downloads\innventure-hub-windows
  4. Run:  powershell -ExecutionPolicy Bypass -File .\install.ps1
  5. Enter the server address and the code when asked.
  It should say "Installed and running". Ask Home Office to print a test page:
       npm run admin -- printer:test RUSTY Kitchen

WHAT IT DOES TO THE PC
  - Program:   C:\Program Files\Innventure Hub   (Node.js, signed by the OpenJS Foundation)
  - Data/log:  C:\ProgramData\Innventure Hub     (readable only by the hub and administrators)
  - Start-up:  Task Scheduler task "Innventure Hub", runs at start-up as Local Service,
               restarts every minute if it stops.
  - Network:   connects out to the EPOS server (https) and to printers on this network only
               (private addresses, ports 9100-9109). It opens no ports and accepts no connections.

UPDATE     Run install.ps1 from the new version. It keeps the hub's identity.
REMOVE     powershell -ExecutionPolicy Bypass -File .\uninstall.ps1  (and revoke it at Home Office)
CHECK      Open C:\ProgramData\Innventure Hub\hub.log (as administrator).
