/* MNEMO deep-dive — shared reveal-on-scroll + active-anchor behavior */
(function(){
  const els = document.querySelectorAll('.card,.step,.phase,.hubcard,.deflist,.tbl-wrap,.diagram,.callout');
  const io = new IntersectionObserver((entries)=>{
    entries.forEach(e=>{
      if(e.isIntersecting){
        e.target.classList.add('in');
        io.unobserve(e.target);
      }
    });
  },{threshold:.08, rootMargin:'0px 0px -6% 0px'});
  // stagger siblings within the same grid for a cascade feel
  const grids = new Map();
  els.forEach(el=>{
    const parent = el.parentElement;
    if(!grids.has(parent)) grids.set(parent, 0);
    const i = grids.get(parent); grids.set(parent, i+1);
    el.style.transitionDelay = Math.min(i*55, 330) + 'ms';
    io.observe(el);
  });
})();
