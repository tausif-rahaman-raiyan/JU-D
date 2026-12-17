// Shared visual identity loaded by every authenticated application page.
const logoUrl = "./assets/images/jud-logo.svg";
if (!document.querySelector('link[rel="icon"]')) {
  const favicon = document.createElement("link");
  favicon.rel = "icon";
  favicon.type = "image/svg+xml";
  favicon.href = logoUrl;
  document.head.appendChild(favicon);
}
const authMark = document.querySelector(".auth-hero-mark");
if (authMark) {
  const image = document.createElement("img");
  image.className = "auth-hero-mark-img";
  image.src = logoUrl;
  image.alt = "";
  image.setAttribute("aria-hidden", "true");
  authMark.replaceWith(image);
}
if (!document.querySelector(".site-footer")) {
  const footer = document.createElement("footer");
  footer.className = "site-footer";
  footer.innerHTML = '<div class="site-footer-inner"><div class="footer-socials"><a class="footer-social-link" href="https://github.com/tausif-rahaman-raiyan" target="_blank" rel="noopener noreferrer"><img src="https://cdn-icons-png.flaticon.com/512/733/733553.png" alt=""><span>GitHub</span></a><a class="footer-social-link" href="https://www.instagram.com/tausifrahamanraiyan/" target="_blank" rel="noopener noreferrer"><img src="https://cdn-icons-png.flaticon.com/512/174/174855.png" alt=""><span>Instagram</span></a></div><p class="footer-copy">© 2026 Tausif Rahaman Raiyan. All Rights Reserved.</p><p class="footer-suggestion">For any suggestion — <a href="https://forms.gle/dVK1b66hMPAYAQqB6" target="_blank" rel="noopener noreferrer">Share your feedback</a></p></div>';
  document.body.appendChild(footer);
}
const brandingStyle = document.createElement("style");
brandingStyle.textContent = '.brand-mark-img{width:36px;height:36px;object-fit:contain;flex:0 0 auto;border-radius:8px;background:#050505}.auth-hero-mark-img{width:76px;height:76px;object-fit:contain;display:block;border-radius:12px;background:#050505}.site-footer{margin-top:clamp(40px,7vw,88px);border-top:1px solid var(--border);background:var(--surface);padding:28px 16px calc(24px + env(safe-area-inset-bottom))}.site-footer-inner{width:min(var(--container-max),100%);margin:0 auto;display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center}.footer-socials{display:flex;align-items:center;justify-content:center;gap:22px;flex-wrap:wrap}.footer-social-link{display:inline-flex;align-items:center;gap:8px;color:var(--text);font-size:var(--text-sm);font-weight:600}.footer-social-link:hover{color:var(--primary);text-decoration:none}.footer-social-link img{width:21px;height:21px;object-fit:contain}.footer-copy,.footer-suggestion{font-size:var(--text-xs);color:var(--text-muted)}.footer-suggestion a{font-weight:600;text-decoration:underline;text-underline-offset:3px}';
document.head.appendChild(brandingStyle);
