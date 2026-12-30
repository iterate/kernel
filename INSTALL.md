# Install Iterate

Use an empty directory with Git, Node 26, pnpm 12 and the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/). The owner needs Workers Paid, R2 and an active, unused zone. Iterate takes the whole zone, including email. Use an owner address outside it.

Run `cf auth login` as the owner, or use the environment supplied in a managed sandbox. Export `DOMAIN` as the zone name. Run this block from the same directory again to resume an interrupted deploy.

```bash
if [ ! -d kernel/.git ]; then git clone --depth 1 https://git.iterate.com/repos/kernel; fi
cd kernel
bash core/alchemy/install.sh
```

If Cloudflare is still starting the state worker or reports `ConsumerScriptUnbound`, wait two minutes and resume. After creation, open `https://iterate.<domain>/sign-in` or your room link, verify the owner’s email and add a passkey.
