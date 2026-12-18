/** Rewrites each `<time datetime>` into the viewer's own time zone; without script the page keeps its UTC text. */
export const LOCAL_TIME_SCRIPT = `for(const t of document.querySelectorAll('time[datetime]')){const d=new Date(t.dateTime);if(!isNaN(d))t.textContent=d.toLocaleString(undefined,{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',timeZoneName:'short'})}`

/** SHA-256 of the script, for the CSP; test/ui.test.ts checks it. */
export const LOCAL_TIME_HASH = 'oSCfmpcjV2xZuFWGqaaDgNGv8PQsIutVr4sYtwYS9lY='
