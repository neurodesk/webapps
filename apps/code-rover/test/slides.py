"""Check the authored PowerPoint file, including image hyperlinks."""
from sys import argv
from urllib.parse import urlparse, parse_qs
from xml.etree.ElementTree import fromstring
from zipfile import ZipFile

with ZipFile(argv[1]) as deck:
    xml = {name: fromstring(deck.read(name)) for name in deck.namelist()
           if name.endswith(('.xml', '.rels'))}
    for week in range(1, 15):
        assert f'ppt/slides/slide{week}.xml' in xml
        rels = xml[f'ppt/slides/_rels/slide{week}.xml.rels']
        links = [urlparse(r.get('Target')) for r in rels if r.get('TargetMode') == 'External']
        assert len(links) == 6
        for item in links:
            assert (item.scheme, item.netloc) == ('https', 'engg1001.sciget.org')
            args = parse_qs(item.query)
            assert args['week'] == [str(week)]
            assert set(args) <= {'week', 'live', 'voyage', 'learn', 'lab'}
            assert {'live', 'learn', 'voyage'} & set(args)
print('14 slides and 84 course links verified.')
