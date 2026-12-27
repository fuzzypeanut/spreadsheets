# LibreOffice Calc as an independent Office client. It recalculates and rewrites XLSX files. Test use only.
ARG BASE=debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
FROM $BASE
RUN apt-get update && apt-get install -y --no-install-recommends libreoffice-calc-nogui && rm -rf /var/lib/apt/lists/*
# Recalculate every formula on load instead of trusting the results in the file.
COPY registrymodifications.xcu /profile/user/registrymodifications.xcu
RUN chmod -R a+rwX /profile
ENTRYPOINT ["soffice", "-env:UserInstallation=file:///profile", "--headless", "--convert-to", "xlsx:Calc MS Excel 2007 XML", "--outdir", "/out"]
