import copy,importlib.util,pathlib,unittest
path=pathlib.Path(__file__).parents[2]/'scripts'/'migrate-imported-playback.py'
spec=importlib.util.spec_from_file_location('playback_migration',path)
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def canvas():
 return {'elements':[{'id':'existing','type':'text','left':10,'top':20,'width':100,'height':30,'rotate':0,'content':'<p>Question &gt; 0</p>'}]}
class PlaybackMigrationTests(unittest.TestCase):
 def test_binds_to_existing_ids_without_replacing_content(self):
  old=canvas();fresh=copy.deepcopy(old);fresh['elements'][0]['id']='parsed'
  fresh['pptxPlayback']={'version':1,'initial':[],'steps':[[{'elementId':'parsed','action':'show','filter':'fade','durationMs':500,'delayMs':0}]],'warnings':[],'sourceIds':{'parsed':['34']}}
  before=copy.deepcopy(old);plan=m.bind_page(old,fresh)
  self.assertEqual(old,before);self.assertEqual(plan['steps'][0][0]['elementId'],'existing')
  self.assertEqual(plan['sourceIds'],{'existing':['34']})
 def test_rejects_changed_geometry_or_content(self):
  old=canvas();fresh=copy.deepcopy(old);fresh['elements'][0]['top']+=1
  self.assertIsNone(m.bind_page(old,fresh))
  fresh=copy.deepcopy(old);fresh['elements'][0]['content']='<p>Edited answer</p>'
  self.assertIsNone(m.bind_page(old,fresh))
 def test_html_entity_and_whitespace_formats_are_equivalent(self):
  old=canvas();fresh=copy.deepcopy(old);fresh['elements'][0]['content']='<p>Question&#160;&gt; 0</p>'
  self.assertIsNotNone(m.bind_page(old,fresh))
 def test_retains_static_pages_as_zero_step_plans(self):
  self.assertEqual(m.bind_page(canvas(),canvas())['steps'],[])
if __name__=='__main__':unittest.main()
