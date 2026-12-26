# Open TradingSys on your phone | Tailscale setup

The phone is a remote control; the backend still runs on the Windows computer. The computer must be on, online and not asleep. The phone can use mobile data and does not have to be on the same Wi-Fi as the computer. No router port forwarding is needed.

## 1. Sign in on both devices

Install Tailscale on the computer and the phone from the [Tailscale website](https://tailscale.com/download) or an app store, and sign in to the same network with **the same account of the same person**. Allow the VPN connection on the phone and make sure the computer appears in the device list. If the devices are only on the same network but use different accounts, the panel refuses access. Do not use a tagged, unattended node in place of a personal computer.

## 2. Start the phone page service on the computer

Read the README first. Install Node.js 22 or newer. Work in an isolated environment, not alongside an existing live backend. Open the extracted TradingSys folder that contains `trade`, type `powershell` in the address bar and press Enter. Run these one by one:

```powershell
node --version
tailscale status
tailscale serve status
```

If another service already uses the default HTTPS root address, stop here and do not overwrite it. Once you are sure there is no conflict, run:

```powershell
node .\trade\mobile-server.cjs
```

Keep the window open; no output can be normal. Then open a **second PowerShell window** in the same folder:

```powershell
Test-NetConnection 127.0.0.1 -Port 8771 -InformationLevel Quiet
```

True means something is listening on the port. If the first window reports that the port is in use, find out what the old service is before you go on to forwarding. If it returns False, check Node, the folder and the error in the first window.

## 3. Turn on HTTPS inside your private network only

In the second window, run (with a recent version of Tailscale):

```powershell
tailscale serve --bg http://127.0.0.1:8771
tailscale serve status
```

On first use, an administrator may have to enable MagicDNS, HTTPS certificates or Serve as the terminal instructs. The certificate host name may appear in public certificate transparency logs, so do not use your real name or sensitive information as the device name. **Do not turn on Funnel and do not open a public port.**

## 4. Open it on the phone

Keep Tailscale connected on the phone, and copy the full `https://…ts.net/` address from the previous step into Safari or Chrome. Do not use the computer's IP address or localhost, and do not add :8771 yourself. On an iPhone you can tap "Share → Add to Home Screen". On Android, choose "Add to Home screen" or "Install app" in the browser menu.

Just look at the page first; you do not need to place a test order. If you can see the interface, the connection works. If it shows that the trading backend is offline, set up the broker, market data and backend as described in the README. Connecting through Tailscale does not give the shared edition live-trading authorization.

## Common problems and how to turn it off

- **403 / No access**: check the account signed in on both devices, who owns the computer's device entry, and the full HTTPS domain name. Make sure the page is forwarded by Tailscale Serve; do not bypass the identity check. Sign in before you start the page service.
- **Does not open, or 502**: make sure the computer is awake, both devices are online, the first window is still running, the port test in the second window returns True, and Serve points to 127.0.0.1:8771. On a company network, an administrator must also allow access to the HTTPS service on that computer.
- **After a restart**: the `--bg` forwarding may be kept, but the Node process above does not restart by itself. Check the Serve status, then start the page service again.
- **Turning it off**: only if the default port 443 was set up just now for this and has no other use, run `tailscale serve --https=443 off` in the second window and confirm with `tailscale serve status`. Press Ctrl+C in the first window to stop the page service. Closing the page does not cancel orders or stop the trading backend.

[Official Serve documentation](https://tailscale.com/kb/1242/tailscale-serve) · Do not post your own access address, device list or account screenshots in group chats.
