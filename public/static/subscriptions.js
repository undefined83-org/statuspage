// Preferences also have a plain POST save button when JavaScript is unavailable.
const form = document.querySelector('.sub-manage');
if (form) {
    const status = form.querySelector('.sub-manage-status');
    let timer, saving = false, dirty = false, leaving = false;
    async function save() {
        if (saving || leaving)
            return;
        saving = true;
        do {
            dirty = false;
            status.textContent = 'Saving…';
            try {
                const response = await fetch(form.action, { method: 'POST', body: new FormData(form) });
                if (!response.ok)
                    throw new Error('save failed');
                const html=new DOMParser().parseFromString(await response.text(),'text/html');
                const next=html.querySelector('.sub-manage-forecast');
                if(next)form.querySelector('.sub-manage-forecast').replaceChildren(...next.childNodes);
                status.textContent = 'Changes saved';
            }
            catch {
                status.textContent = 'Changes could not be saved. Please try Save changes again.';
                break;
            }
        } while (dirty && !leaving);
        saving = false;
    }
    form.addEventListener('change', () => {
        dirty = true;
        clearTimeout(timer);
        timer = setTimeout(save, 250);
    });
    form.addEventListener('submit', async (event) => {
        clearTimeout(timer);
        // Let a native unsubscribe POST finish after any pending preference save.
        if (saving) {
            event.preventDefault();
            leaving = true;
            while (saving)
                await new Promise(resolve => setTimeout(resolve, 30));
            form.requestSubmit(event.submitter);
        }
        else
            leaving = true;
    });
}
