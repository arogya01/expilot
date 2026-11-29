// Read-mostly probe of the live server for contract evidence. Usage: npx tsx --env-file=.env.local infra/probe.ts <GET|POST> <path-under-environments/{env}/>
const [method, path] = process.argv.slice(2);
const base = `${process.env.FLAGSMITH_API_URL}environments/${process.env.FLAGSMITH_ENVIRONMENT_KEY}/`;
const res = await fetch(base + path, { method, headers: { "content-type": "application/json", authorization: `Api-Key ${process.env.FLAGSMITH_ORG_API_KEY}` } });
console.log("HTTP", res.status, "retry-after:", res.headers.get("retry-after"));
console.log((await res.text()).slice(0, 6000));
