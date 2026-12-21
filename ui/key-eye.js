function attachKeyEye(input){
  if(!document.getElementById('keyEyeStyle')){
    const style=document.createElement('style');
    style.id='keyEyeStyle';
    style.textContent=`
      .key-field{display:block;position:relative;min-width:0;width:100%}
      #avQuick .key-field{flex:1 1 13em}
      .key-field input,#dashboard .key-field input.ap-input{width:100%;padding-right:48px;min-height:44px}
      .key-field input::-ms-reveal{display:none}
      .key-field button.key-eye,#dashboard .key-field button.key-eye{position:absolute;right:3px;top:50%;transform:translateY(-50%);margin:0;padding:0;width:39px;height:38px;min-height:0;display:grid;place-items:center;border:0;border-radius:9px;background:transparent;color:#abbace;box-shadow:none;cursor:pointer;transition:color .18s,background .18s}
      .key-field button.key-eye:is(:hover,:focus-visible,[aria-pressed=true]),#dashboard .key-field button.key-eye:is(:hover,:focus-visible,[aria-pressed=true]){background:#ff88251a;color:#ff964c}
      .key-eye:focus-visible{outline:2px solid #ff964c}
      .key-eye svg{width:21px;height:21px;pointer-events:none}
      .key-eye line{stroke-dasharray:30;stroke-dashoffset:30;transition:stroke-dashoffset .18s}
      .key-eye[aria-pressed=true] line{stroke-dashoffset:0}
      @media(prefers-reduced-motion:reduce){.key-field .key-eye line{transition:none}}
    `;
    document.head.append(style);
  }
  const wrapper=document.createElement('span'),eye=document.createElement('button');
  wrapper.className='key-field';
  eye.type='button';eye.className='key-eye';
  eye.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/><line x1="3" y1="3" x2="21" y2="21"/></svg>';
  const form=input.form;
  input.before(wrapper);
  wrapper.append(input,eye);
  function setVisible(visible){
    const start=input.selectionStart,end=input.selectionEnd;
    input.type=visible?'text':'password';
    if(start!==null)input.setSelectionRange(start,end);
    eye.title=visible?'إخفاء مفتاح التحقق':'إظهار مفتاح التحقق';
    eye.setAttribute('aria-label',eye.title);
    eye.setAttribute('aria-pressed',String(visible));
  }
  eye.onmousedown=e=>e.preventDefault();
  eye.onclick=()=>setVisible(input.type==='password');
  form.addEventListener('reset',()=>setVisible(false));
  setVisible(false);
  return setVisible;
}
