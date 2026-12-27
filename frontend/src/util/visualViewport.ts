/**
 * Publishes the part of the screen the on-screen keyboard leaves free as the CSS variables `--visual-viewport-height`
 * and `--visual-viewport-top`. The keyboard only shrinks the visual viewport on iOS, and on Android depending on the
 * browser, so neither `100%` nor `dvh` takes it into account.
 */
export function trackVisualViewport() {
    const viewport = window.visualViewport;
    if (viewport == undefined) {
        return;
    }
    const style = document.documentElement.style;
    const update = () => {
        if (Math.abs(viewport.scale - 1) > 0.01) {
            // zoomed in by the user: the page keeps its layout, only a part of it is visible
            style.removeProperty("--visual-viewport-height");
            style.removeProperty("--visual-viewport-top");
            return;
        }
        style.setProperty("--visual-viewport-height", `${viewport.height}px`);
        style.setProperty("--visual-viewport-top", `${viewport.offsetTop}px`);
    };
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    update();
}
