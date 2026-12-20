"""Create the dry, two-track DAWproject fixture from synthesized audio."""
import numpy as np, soundfile as sf,zipfile
from pathlib import Path
d = Path(__file__).resolve().parent / "generated"
d.mkdir(exist_ok=True)
fs=44100
n=16*fs
keys=np.zeros((n,2));drums=keys.copy()
rng=np.random.default_rng(2609)
for b,ch in enumerate([(50,57,60,64,65,69),(43,55,59,62,64,69),(48,55,59,62,64,67),(45,52,55,60,64,71)]*2):
 for j,m in enumerate(ch):
  start=round((b*2+j*.019)*fs)
  t=np.arange(min(n-start,fs*3))/fs
  phi=2*np.pi*440*(2**((m-69)/12))*t
  y=.041*np.minimum(t/.005,1)*np.exp(-t*1.8)*(np.sin(phi+1.2*np.sin(2*phi)*np.exp(-t*8))+.22*np.sin(phi*2.002))
  keys[start:start+len(t)]+=y[:,None]*np.array([1-.07*j,.61+.07*j])
 for j in range(4):
  a=(b*2*fs+j*fs//2)
  t=np.arange(fs//2)/fs
  if j%2==0: y=.115*np.exp(-t*15)*np.sin(2*np.pi*(53*t+1.6*(1-np.exp(-t*58))))
  else:y=.021*np.exp(-t*23)*rng.normal(0,1,len(t))+.023*np.exp(-t*23)*np.sin(2*np.pi*173*t)
  drums[a:a+len(t)]+=y[:,None]
for name,x in [('Keys',keys),('Pulse',drums)]:
 x[-fs//4:]*=np.linspace(1,0,fs//4)[:,None]
 sf.write(d/(name+'.wav'),x,fs,subtype='PCM_24')
def channel(i,master=False):
 name='Master' if master else ['Keys','Pulse'][i]
 dest='role="master"' if master else 'role="regular" destination="mc"'
 c='mc' if master else 'c'+str(i)
 color=['#579e8b','#c38351','#9e9e9e'][i]
 return f'<Track contentType="audio" loaded="true" id="t{i}" name="{name}" color="{color}"><Channel audioChannels="2" {dest} solo="false" id="{c}"><Mute value="false" id="m{i}"/><Pan max="1" min="0" unit="normalized" value="0.5" id="p{i}"/><Volume max="2" min="0" unit="linear" value="1" id="v{i}"/></Channel></Track>'
def lane(i,name):
 return f'<Lanes track="t{i}" id="l{i}"><Clips id="cs{i}"><Clip time="0" duration="32" playStart="0" contentTimeUnit="seconds" name="{name}"><Audio algorithm="raw" channels="2" sampleRate="44100" duration="16" id="wav{i}"><File path="audio/{name}.wav"/></Audio></Clip></Clips></Lanes>'
with zipfile.ZipFile(d/'CodexMix-Check.dawproject','w',zipfile.ZIP_DEFLATED) as z:
 z.writestr('project.xml','<?xml version="1.0" encoding="UTF-8"?><Project version="1.0"><Application name="CodexMix" version="1.0"/><Transport><Tempo unit="bpm" value="120.0" min="20" max="400" id="tempo"/><TimeSignature numerator="4" denominator="4" id="meter"/></Transport><Structure>'+channel(0)+channel(1)+channel(2,True)+'</Structure><Arrangement id="arr"><Lanes timeUnit="beats" id="ln">'+lane(0,'Keys')+lane(1,'Pulse')+'</Lanes></Arrangement><Scenes/></Project>')
 z.writestr('metadata.xml','<?xml version="1.0" encoding="UTF-8"?><MetaData><Title>CodexMix-Check</Title><Artist>CodexMix</Artist></MetaData>')
 for name in ['Keys','Pulse']:z.write(d/(name+'.wav'),'audio/'+name+'.wav')
print(d/'CodexMix-Check.dawproject')
