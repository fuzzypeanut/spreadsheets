import {Preferences} from './preferences';
import {mount as mountComponent, unmount} from 'svelte';
import App from './ui/App.svelte';
import ContentPicker from './native/ContentPicker.svelte';
import ContentSource from './native/ContentSource.svelte';
import Library from './native/Library.svelte';
import {draftsWritten} from './native/drafts';
import {hostedServices,type Request} from './native/services';
import type {ThemeChoice} from './services/types';
import type {Source} from './model/shown';
import './styles/tokens.css';

interface Context {
  user:{actorId:string};
  organization:string;
  location:string;
  navigate(path:string):boolean;
  request:Request;
  /** The Shell shows this application in a dialog, in which a member chooses content for another application. */
  contentPicker?:{choose(choice:{reference:string;name:string;live:boolean}):void;cancel():void};
  /** A member opens the source of content in another application. The reference is untrusted. */
  contentSource?:{reference:string};
}
declare const sheetsStyles:string;

/** What the next opened workbook shows first. It is only in memory, and only for that one opening. */
let arriving:{book:string;source:Source|undefined}|undefined;

export async function mount(target:HTMLElement,context:Context) {
  const document=target.ownerDocument;
  const root=document.createElement('div');
  const {contentPicker,contentSource}=context;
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
  const currentTheme = () => (choice === 'system' ? document.documentElement.dataset.theme : choice) === 'dark' ? 'dark' : 'light';
  const setTheme = () => {root.dataset.theme=currentTheme();themeChanged();};
  const theme = new MutationObserver(setTheme);
  setTheme();
  theme.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
  const dispose=()=>{
    document.adoptedStyleSheets=document.adoptedStyleSheets.filter(candidate=>candidate!==stylesheet);
    theme.disconnect();
    preferences.dispose();
    root.remove();
  };
  const request:Request=(path,options)=>context.request(path,options);
  const navigate=(path:string)=>context.navigate(path);
  try {
    const base='/apps/'+encodeURIComponent(context.organization)+'/org.fuzzypeanut.spreadsheets';
    const place=context.location.split('?')[0];
    const source=arriving?.book===route?.[1]?arriving?.source:undefined;
    arriving=undefined;
    const component=contentPicker && place==='/content-picker'
      ? mountComponent(ContentPicker,{target:root,props:{request,choose:choice=>contentPicker.choose(choice)}})
      : contentSource && place==='/content-source'
      ? mountComponent(ContentSource,{target:root,props:{request,base,reference:contentSource.reference,found:(book,from)=>{
        arriving={book,source:from};
        navigate('/workbook/'+book);
      }}})
      : route
      ? mountComponent(App,{target:root,props:{initialId:route[1],source,services:{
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
