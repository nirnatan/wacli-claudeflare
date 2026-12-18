/** The one script the pages carry: shows each `<time datetime>` in the viewer's time zone (without script the UTC text stays), and makes each `button[data-copy]` (hidden until now) copy the text of the element whose id it names. */
export const PAGE_SCRIPT = `for(const t of document.querySelectorAll('time[datetime]')){const d=new Date(t.dateTime);if(!isNaN(d))t.textContent=d.toLocaleString(undefined,{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',timeZoneName:'short'})}for(const b of document.querySelectorAll('button[data-copy]')){b.hidden=false;b.onclick=()=>navigator.clipboard.writeText(document.getElementById(b.dataset.copy).textContent).then(()=>{b.textContent='Copied'},()=>{b.textContent='Copy failed: select the key and copy it'})}`

/** SHA-256 of the script, for the CSP; test/ui-page-script.test.ts checks it. */
export const PAGE_SCRIPT_HASH = '26kiS46hOO9GRCWINRf57Jma/QTIHqMHIMiWTyhUb6E='
