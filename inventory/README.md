# Makerspace Inventory

A web app for the 3D Lab spare parts: scan boxes in, record parts that people use, do shelf counts, print PLS289 labels and make the order list. It is plain HTML and JavaScript with no build step. GitHub Pages serves it, and the SharePoint page shows it in an Embed web part.

The data (stock, scans, barcodes, people) is one file, `inventory.json`, in a separate data repo. Every computer reads and writes that file, so all computers show the same stock.

## Set up (one time)

### 1. Turn on GitHub Pages for this repo

1. In GitHub, open **Yazaki-Makerspace/Yazaki-Makerspace → Settings → Pages**.
2. Under **Build and deployment**, set **Source** to *Deploy from a branch*, then set the branch to `main` and the folder to `/ (root)`. Click **Save**.
3. After about a minute, the app is at `https://yazaki-makerspace.github.io/Yazaki-Makerspace/inventory/`.

### 2. Make the data repo

1. In GitHub, click **New repository**. Set the owner to **Yazaki-Makerspace** and the name to `inventory-data`.
2. Select **Public** or **Private**. Public lets anyone see the stock without a key.
3. Select **Add a README file**, so the repo has a `main` branch. Click **Create repository**.

The app makes `inventory.json` the first time a computer with the key connects.

### 3. Make the access key

1. In GitHub, open your picture → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Name: `Makerspace inventory`. Expiration: the longest that GitHub lets you select (up to 1 year). Write the date in your calendar.
3. Resource owner: **Yazaki-Makerspace**. Repository access: **Only select repositories** → `inventory-data`.
4. Permissions → Repository permissions → **Contents: Read and write**. Leave all other permissions at *No access*.
5. Click **Generate token** and copy it. GitHub shows it one time only.

If the organization must approve tokens, an organization owner approves it under **Organization settings → Personal access tokens → Pending requests**.

Do not put the key in a file, an email or a chat. Paste it only into the app.

### 4. Connect each computer

On each computer that will scan:

1. Open the app. Click **Settings**.
2. Select **Shared GitHub repo**. Owner `Yazaki-Makerspace`, data repo `inventory-data`, branch `main`, file `inventory.json`.
3. Paste the key. Click **Connect and save**.

The key stays in that browser on that computer. A computer with no key can view the stock but cannot change it. When the key expires, make a new one (step 3) and paste it on each computer again.

### 5. Add the app to SharePoint

1. Edit the SharePoint page. Add an **Embed** web part.
2. Paste this code:

   ```html
   <iframe src="https://yazaki-makerspace.github.io/Yazaki-Makerspace/inventory/" width="100%" height="1100" style="border:0"></iframe>
   ```

3. If SharePoint says that embedding from this site is not allowed, a site owner adds `yazaki-makerspace.github.io` under **Site settings → HTML Field Security**.

Each browser keeps the key for the address where it opens the app. The page in SharePoint and the page opened directly each need the key one time.

### 6. Do the first full count

The app starts with every part at 0. Before you use the order list, do a full count on the **Count** page.

## The scanner (Tera HW0009)

The scanner works like a keyboard. It types the barcode and then presses Enter.

1. Put the USB receiver into the lab computer. The scanner and the receiver come paired.
2. Open the app on the **Receive**, **Use** or **Count** page. Scan a Bambu box.
3. If the app shows the barcode, the scanner is ready. If the characters are wrong, set the scanner's keyboard language to US with the setup codes in its manual.
4. If nothing happens after a scan, set the scanner to add Enter (CR) after each scan, with the setup codes in its manual.

The receiver pairs with one computer at a time. For an audit away from the computer, use the scanner's inventory (offline) mode, then upload the stored scans with the app open on the **Count** page.

Manual: [Tera HW0009 user manual](https://www.manualslib.com/manual/3599669/Tera-Hw0009.html).

## How the work goes

- **Receive:** Scan each box from a shipment, then press **Done**. The stock goes up and the **Labels** page gets one label for each box.
- **First scan of a new barcode:** the app asks which part it is and how many pieces are in a box. It remembers this for the next scans. Install-guide QR codes are refused.
- **Use:** Scan the box when you take a part, or press **Take 1**. Each scan is one piece.
- **Count:** Scan every box on the shelf, or type the numbers. Press **Apply count**.
- **Labels:** Select the shipments and the first free label on the sheet. Press **Print**, then **Mark as printed**.
- **Order list:** Parts at or below their minimum show here, with the boxes to order, the price and the store link. Export it for Excel. After you order, press **Mark as ordered**.

### Low-stock rule

Each part has a minimum (Stock page → click the part). The app also looks at use in the last 90 days. A part is low when its stock plus anything on order is at or below the larger of:

- the minimum, and
- 1.5 × the delivery time (7 days) × the pieces used each day.

The suggested order brings stock to that level, plus the pieces used in 60 days. Settings changes these numbers.

## Items that are not Bambu parts

On the **Stock** page, click **Add an item**. For items with no barcode of their own, select **Print a barcode on this item's label**. The label then gets a Code 128 barcode of the part number, and a scan of that label works like a box barcode.

## Files

- `index.html`, `css/`, `js/`: the app.
- `data/catalog.json`: the 44 Bambu parts the app starts with, from `BambuPartsLabels.xlsx`, with prices from the November 2026 order.
- `img/parts/`: part photos from the master label file. To add a photo, put `<part number>.jpg` here and enter `img/parts/<part number>.jpg` as the item's photo.
- `css/labels.css`: the PLS289 label layout. It matches `BambuPartsLabels_PLS289.docx`.
