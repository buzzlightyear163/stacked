import asyncio, sys
from playwright.async_api import async_playwright
from PIL import Image
jobs = [a.split(':') for a in sys.argv[1:]]  # name:w:h:outw:outh
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        for name, w, h, ow, oh in jobs:
            pg = await b.new_page(viewport={'width': int(w), 'height': int(h)}, device_scale_factor=2)
            errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
            await pg.goto(f'file:///home/claude/stacked/brand/src/{name}.html')
            await pg.wait_for_function('window.DONE===1', timeout=10000)
            await pg.wait_for_timeout(200)
            out = f'/home/claude/stacked/brand/{name}.png'
            await pg.screenshot(path='/tmp/_r.png')
            Image.open('/tmp/_r.png').convert('RGB').resize((int(ow), int(oh)), Image.LANCZOS).save(out)
            print(name, 'ok', errs)
        await b.close()
asyncio.run(main())
