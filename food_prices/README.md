# Modul: Statistične cene živil (OPSI & SiStat PCAXIS)

Ta modul predstavlja rešitev praktične naloge za integracijo **Odprtih podatkov Slovenije (OPSI)** in obdelavo statističnih datotek v formatu **PCAXIS (`.px`)** z uporabo knjižnice **`pyaxis`** ter dinamično vizualizacijo v **Chart.js**.

V okviru celovitega projekta **Anti-Wolt: Čistilec Hladilnika** ta modul zagotavlja uradne maloprodajne cene osnovnih živil in gostinskih storitev v Sloveniji, kar omogoča avtomatski izračun finančnega prihranka pri kuhanju doma iz ostankov v hladilniku napram naročanju dostave hrane prek Wolt/Glovo.

---

## 1. Uporabljeni podatki in vir

- **Vir podatkov:** [Nacionalni portal odprtih podatkov Slovenije (OPSI)](https://podatki.gov.si/) / [Baza SiStat Statističnega urada RS (SURS)](https://pxweb.stat.si/SiStat/sl)
- **Tabela / Matrika:** `0411005S.px`
- **Naziv zbrike:** *Povprečne drobnoprodajne cene izdelkov in storitev, Slovenija, letno*
- **Format podatkov:** **PCAXIS (`.px`)**
- **Časovna serija:** 2018–2025
- **Število zapisov:** 1.296 veljavnih cenovnih zapisov za več kot 160 posameznih izdelkov in storitev.

---

## 2. Zakaj PCAXIS in knjižnica `pyaxis`?

**PCAXIS (`.px`)** je mednarodni standardni večdimenzionalni format statističnih uradov (SURS v Sloveniji, SCB na Švedskem, BFS v Švici, INE v Španiji itd.). Format v eni sami datoteki združuje:
1. **Bogate metapodatke:** Naslov, avtorske pravice, merske enote, časovne žige posodobitev, šifrante spremenljivk ter večjezične oznake.
2. **Podatkovno matriko:** Večdimenzionalno tabelo vrednosti.

V programskem jeziku Python format razčlenjujemo s specializirano knjižnico **`pyaxis`**:
```python
from pyaxis import pyaxis

# Razčlenitev PCAXIS datoteke v DataFrame in slovar metapodatkov
px_data = pyaxis.parse('data/0411005S.px', encoding='cp1250')

# Metapodatki
metadata = px_data['METADATA']

# Glavni podatkovni okvir (Pandas DataFrame)
df = px_data['DATA']
```

---

## 3. Arhitektura in obdelava podatkov

Struktura modula je razdeljena na samostojne, visoko kohezivne komponente:

```
food_prices/
│
├── client.py            # Prenašalec podatkov iz SiStat PxWeb API (s samodejnim predpomnjenjem)
├── processor.py         # Razčlenjevalnik s pyaxis, kategorizacija, filtriranje in agregacije
├── ai_advisor.py        # LLM storitev (OpenRouter / NVIDIA Nemotron 3 Ultra) & deserializacija v Python razred
├── grpc_server.py       # Samostojni gRPC strežnik (AntiWoltService na portu 50051)
├── grpc_client.py       # gRPC odjemalec (stub), ki ga uporablja Flask
├── pipe_server.py       # Samostojni strežnik poimenovane cevi (\\.\pipe\anti_wolt_matcher)
├── pipe_client.py       # Odjemalec poimenovane cevi z obravnavo nedostopnosti in retry logiko
├── rabbit_client.py     # RabbitMQ odjemalec (objava ukazov, SSE poslušalec, bralnik zivila.xml)
├── rabbit_worker.py     # Samostojni RabbitMQ delavec (prefetch=1, atomično posodabljanje zivila.xml)
├── env_loader.py        # Centralizirano nalaganje korenske .env datoteke
├── app.py               # Spletni strežnik (Flask) kot gRPC/Pipe/RabbitMQ prehod + SSE most za brskalnik
├── requirements.txt     # Odvisnosti modula
│
├── protos/
│   ├── anti_wolt.proto          # Definicija 1 storitve, podatkovnih tipov in 5 RPC klicev
│   ├── anti_wolt_pb2.py         # Generirani Protobuf razredi
│   └── anti_wolt_pb2_grpc.py    # Generirani gRPC nastavki (stub / servicer)
│
├── data/
│   └── 0411005S.px      # Lokalno predpomnjena PCAXIS datoteka
│
├── templates/
│   └── index.html       # Spletni vmesnik nadzorne plošče (Dashboard) z AI Chef obrazcem
│
└── static/
    ├── css/style.css    # Prilagojeni CSS stili
    └── js/dashboard.js  # Dinamično pridobivanje (fetch), Chart.js grafi in krmiljenje AI asistenta
```

### Ključne metode obdelave podatkov (`processor.py`):
1. **Rekonstrukcija hierarhije kategorij (COICOP):** V tabeli SURS so kategorije zapisane kot vrstice brez pik (`01.1.1 KRUH...`), izdelki pa se začnejo s tremi pikami (`...Riž, beli (kg)`). Procesor samodejno preslika vsak izdelek v njegovo matično kategorijo.
2. **Izluščenje merskih enot:** Iz imena izdelka se z regularnim izrazom ločita čisto ime in merska enota (`kg`, `l`, `10 kosov`, `porcija`).
3. **Dinamično filtriranje (`get_filtered_prices`):** Filtriranje po prehranski skupini, letu in iskalnem nizu po imenu.
4. **Agregacija inflacije (`get_inflation_leaders`):** Izračun odstotne rasti cen med letoma 2018 in 2025 za rangiranje najbolj podraženih živil.
5. **Anti-Wolt Primerjalnik (`get_anti_wolt_comparison`):** Izračun dejanskega stroška domače priprave obroka (testenine, pica, kosilo, kava) in neposredna primerjava s ceno gostinske porcije / dostave iz iste uradne statistike SURS.

---

## 4. REST API Končne točke (`app.py`)

Vse končne točke vračajo podatke v standardnem formatu **JSON**:

| Metoda | Endpoint | Opis |
| :--- | :--- | :--- |
| `GET` | `/` | Servira glavno HTML nadzorno ploščo z grafi Chart.js. |
| `GET` | `/api/grpc-status` | Preveri dosegljivost gRPC strežnika (`127.0.0.1:50051`). |
| `GET` | `/api/pipe-status` | Preveri stanje strežnika poimenovane cevi (`\\.\pipe\anti_wolt_matcher`). |
| `POST` | `/api/pipe/match-recipes` | Prek poimenovane cevi poišče ujemajoče recepte v lokalni bazi in zalogi `data/zivila.xml`. |
| `GET` | `/api/rabbit-status` | Preveri dosegljivost posrednika RabbitMQ in število čakajočih ukazov v vrsti. |
| `GET` | `/api/fridge` | Vrne trenutno vsebino `data/zivila.xml`, kategorije in zadnja obvestila iz RabbitMQ. |
| `POST` | `/api/fridge/add` | Objavi ukaz za dodajanje živila v RabbitMQ vrsto (`202 Accepted`). |
| `POST` | `/api/fridge/action` | Objavi ukaz za porabo (`consume`) ali brisanje (`delete`) živila v RabbitMQ vrsto (`202 Accepted`). |
| `GET` | `/api/stream/fridge-events` | SSE tok za posodobitve pametnega hladilnika iz RabbitMQ brez osveževanja strani. |
| `GET` | `/api/metadata` | Vrne metapodatke tabele, nabor let in seznam prehranskih kategorij. |
| `GET` | `/api/prices` | Prek gRPC vrne filtrirane cene (parametri: `year`, `category`, `search`). |
| `GET` | `/api/history` | Prek gRPC vrne časovno vrsto cen za izdelek (parameter: `product`). |
| `GET` | `/api/categories-trend` | Vrne letna povprečja cen po izbranih skupinah COICOP. |
| `GET` | `/api/inflation` | Prek gRPC vrne živila z največjo stopnjo podražitve (parametri: `start_year`, `end_year`, `limit`). |
| `GET` | `/api/comparison` | Prek gRPC vrne podatke za Anti-Wolt primerjalnik domače hrane proti dostavi. |
| `GET` | `/api/stream/category-inflation` | SSE most za realnočasovno pretakanje podražitev iz gRPC (`StreamCategoryInflation`). |
| `POST` | `/api/refresh` | Prisilno osveži `.px` datoteko neposredno iz strežnika SURS/OPSI. |
| `POST` | `/api/ai-recipe` | Dinamično generira recept iz ostankov prek LLM modela (OpenRouter) in vrne deserializiran JSON. |

---

## 5. Dinamična integracija z velikim jezikovnim modelom (LLM)

Modul vključuje naprednega kulinaričnega asistenta **Anti-Wolt AI Chef**, ki izpolnjuje vse zahteve naloge za integracijo LLM:

1. **Dinamični vprašalni poziv (Prompt):**
   - Vprašanje ni statično, ampak ga aplikacija na strežniku sestavi dinamično na podlagi uporabnikovega vnosa (sestavine, razpoložljiv čas priprave, število porcij, tip obroka, prehranska omejitev) ter **konteksta okolja** (čas in dan v brskalniku).
2. **Uporaba storitve OpenRouter:**
   - Za klic se uporablja brezplačni model **`nvidia/nemotron-3-ultra-550b-a55b`** (prek OpenRouter Chat Completions API).
   - API ključ je varno shranjen v korenski datoteki `.env` pod `OPENROUTER_API_KEY`.
3. **Format JSON in deserializacija v Python razred:**
   - Modelu je predpisana stroga JSON shema z `response_format={"type": "json_object"}`.
   - Odgovor se na strani zaledja deserializira v namenski Python razred **`AiRecipeRecommendation`** (`food_prices/ai_advisor.py`).
   - Razred vsebuje metode za varno pretvorbo tipov (`from_dict`) ter serijalizacijo v slovar (`to_dict`).

---

## 6. Grafična vizualizacija (Chart.js) in dinamičnost

V skladu z navodili naloge so vsi grafični prikazi **dinamični**:
- Ob prvem obisku strani (`DOMContentLoaded`) skripta `static/js/dashboard.js` izvede asinhrone zahteve (`fetch()`) na API končne točke.
- Podatki se obdelajo na strežniku v Pythonu s `pyaxis` ter pošljejo brskalniku, kjer **Chart.js** izriše:
  1. **Anti-Wolt primerjalni stolpčni graf:** Domača priprava vs. gostinska hrana/dostava s prikazom prihrankov.
  2. **Časovni trend (Line Chart):** Gibanje cen posameznega živila od 2018 do 2025 z možnostjo interaktivnega preklopa.
  3. **Vodoravni stolpčni graf (Horizontal Bar):** Rekorderji podražitev v Sloveniji v obdobju 2018–2025.
  4. **Interaktivna tabela:** Iskanje in filtriranje v realnem času brez osveževanja strani (live search & filter).

---

## 7. Navodila za namestitev in zagon

### 7.1 Namestitev odvisnosti
V korenski mapi projekta namestite zahtevane pakete:
```bash
pip install -r food_prices/requirements.txt
```

### 7.2 Zagon gRPC strežnika, poimenovane cevi, RabbitMQ delavca in spletne aplikacije

Aplikacija uporablja ločen gRPC strežnik (`0.0.0.0:50051`), strežnik poimenovane cevi (`\\.\pipe\anti_wolt_matcher`), RabbitMQ posrednik (`127.0.0.1:5672`) z delavcem ter Flask spletni strežnik (`127.0.0.1:5000`), ki deluje kot prehod in SSE most za brskalnik.

0. **Zaženite RabbitMQ v Dockerju (če še ne teče):**
```bash
docker start anti-wolt-rabbitmq
```

1. **V prvem terminalu zaženite gRPC strežnik:**
```bash
python -m food_prices.grpc_server
```

2. **V drugem terminalu zaženite strežnik poimenovane cevi:**
```bash
python -m food_prices.pipe_server
```

3. **V tretjem terminalu zaženite RabbitMQ delavca:**
```bash
python -m food_prices.rabbit_worker
```

4. **V četrtem terminalu zaženite Flask spletno aplikacijo:**
```bash
python -m food_prices.app
```
ali neposredno:
```bash
python food_prices/app.py
```

*(Opcijsko – ponovno prevajanje `.proto` datoteke ob spremembah):*
```bash
python -m grpc_tools.protoc -I . --python_out=. --grpc_python_out=. food_prices/protos/anti_wolt.proto
```

Aplikacija se zažene na lokalnem naslovu:
👉 **[http://127.0.0.1:5000](http://127.0.0.1:5000)**

Odprite povezavo v brskalniku za ogled dinamične nadzorne plošče in realnočasovnega gRPC pretakanja.


