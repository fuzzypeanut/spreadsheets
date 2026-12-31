import {Preferences} from './preferences';
import {mount as mountComponent, unmount} from 'svelte';
import App from './ui/App.svelte';
import Library from './native/Library.svelte';
import {draftsWritten} from './native/drafts';
import {hostedServices,type Request} from './native/services';
import type {ThemeChoice} from './services/types';
import './styles/tokens.css';

interface Context {
  user:{actorId:string};
  organization:string;
  location:string;
  navigate(path:string):boolean;
  request:Request;
}
declare const sheetsStyles:string;

export async function mount(target:HTMLElement,context:Context) {
  const document=target.ownerDocument;
  const root=document.createElement('div');
  const route=/^\/workbook\/([a-f0-9-]{36})$/i.exec(context.location.split('?')[0]);
  root.className=route?'fp-sheets fp-sheets-editor':'fp-sheets';
  const stylesheet=new CSSStyleSheet();
  const selector=':scope.fp-sheets-editor';
  const css=sheetsStyles
    .replace(/:root\[data-theme=[\"']?dark[\"']?\]/g, selector + '[data-theme=dark]')
    .replaceAll(':root',selector)
    .replace(/\bhtml,\s*body\s*\{/g,selector+' {');
  stylesheet.replaceSync('@scope (.fp-sheets) {'+css+`
    :scope.fp-sheets-editor { height:calc(100dvh - 5rem); min-height:25rem; }
    :scope.fp-sheets-editor { --color-primary:var(--accent); --color-on-primary:var(--on-accent); --color-primary-hover:var(--accent); }
  }`);
  document.adoptedStyleSheets=[...document.adoptedStyleSheets,stylesheet];
  target.append(root);
  const preferences = new Preferences((path, options) => context.request(path, options), context.organization, context.user.actorId, target);
  await preferences.load();
  // Without a choice, the editor follows the workspace theme.
  let choice = preferences.read<ThemeChoice>('theme', 'system');
  let themeChanged = () => {};
  const computer = matchMedia('(prefers-color-scheme: dark)');
  const workspaceTheme = () => {
    const theme = document.documentElement.dataset.theme;
    // The theme "System" of the workspace is the setting of the computer.
    return theme === 'dark' || (theme !== 'light' && computer.matches) ? 'dark' : 'light';
  };
  const currentTheme = () => choice === 'dark' || choice === 'light' ? choice : workspaceTheme();
  const setTheme = () => {
    root.dataset.theme=currentTheme();
    // With this class of the Shell its colors are those of the member's own choice.
    root.classList.toggle('fp-theme-preview',!!route&&currentTheme()!==workspaceTheme());
    themeChanged();
  };
  const theme = new MutationObserver(setTheme);
  setTheme();
  theme.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
  computer.addEventListener('change',setTheme);
  const dispose=()=>{
    document.adoptedStyleSheets=document.adoptedStyleSheets.filter(candidate=>candidate!==stylesheet);
    theme.disconnect();
    computer.removeEventListener('change',setTheme);
    preferences.dispose();
    root.remove();
  };
  const request:Request=(path,options)=>context.request(path,options);
  const navigate=(path:string)=>context.navigate(path);
  try {
    const base='/apps/'+encodeURIComponent(context.organization)+'/org.fuzzypeanut.spreadsheets';
    const component=route
      ? mountComponent(App,{target:root,props:{initialId:route[1],services:{
        ...hostedServices(request,context.user.actorId,context.organization,navigate),
        theme: {
          choice: () => choice,
          current: currentTheme,
          set(value) {
            choice = value;
            setTheme();
            void preferences.save({theme:value});
          },
          subscribe(changed) {themeChanged = changed;},
        },
      }}})
      : mountComponent(Library,{target:root,props:{request,navigate,base}});
    // The Shell waits for this before it reloads the page.
    return {async unmount(){try {await unmount(component);} finally {dispose();await draftsWritten();}}};
  } catch(error) {
    dispose();
    throw error;
  }
}
